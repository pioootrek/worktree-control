import { admissionOf, type DatabaseAdmission } from "@/server/database-admission";
import type { ProcessManager } from "@/server/process-manager";
import { ReservationError, type ReservationBinding, type StateStore } from "@/server/state-store";
import type { Project, ProjectSnapshot, ServerCapacityStatus, Worktree } from "@/shared/contracts";
import { createHash } from "node:crypto";
import { basename } from "node:path";

export interface OperationActor {
  owner: string;
  /** Current transport authority, checked in admitted phases after asynchronous waits. */
  revalidate?: () => void;
  humanTestReservation?: (projectId: string, worktreePath: string | null) => void;
  leaseToken?: string;
  /** Scoped agent leases also bind the authenticated principal and credential. */
  binding?: ReservationBinding;
}

/**
 * Exclusive hold on one registration: a registration hold for an unmounted
 * move or detach (`tryAcquireRegistration`), or the lifecycle hold of an
 * operations-runtime mutation (`holdRegistration`).
 */
export interface RegistrationLease {
  /** Idempotent. Lets queued serialized work, maintenance and scans proceed. */
  release(): void;
}

/** Why `holdRegistration` refused: the controller is closing, or the caller's signal aborted while it waited. */
export class LifecycleHoldRefused extends Error {
  constructor(readonly reason: "closing" | "cancelled") {
    super(reason === "closing" ? "The controller is closing." : "The lifecycle hold was cancelled.");
    this.name = "LifecycleHoldRefused";
  }
}

/**
 * The claim slot reader of the legacy fence: only `readSlot`, at the caller's
 * clock. Structurally `ClaimSlotPort["readSlot"]` of the store.
 */
export interface LegacyClaimFenceReader {
  claimSlots(): { readSlot(registrationId: string, now: number): { readonly claim: unknown } | null };
}

export interface ProjectLifecycleOptions {
  /** The runtime clock of the claim time domain (milliseconds); `Date.now` by default. */
  now?: () => number;
}

export function leaseTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The facade creates one authority and shares it across application modules. */
export class ProjectLifecycle {
  private readonly locks = new Map<string, Promise<unknown>>();
  /**
   * The number of granted, unreleased holds per registration: registration
   * holds (`tryAcquireRegistration`) and lifecycle holds (`holdRegistration`).
   * Not a lock: the chain in `locks` orders the work. While a registration
   * counts here, new maintenance and scan permits of it are refused. A hold
   * counts from its grant to its release, never while it only waits in the
   * chain, so it neither masks an earlier holder nor fences serialized work
   * ahead of it (cache deletion takes its maintenance permit inside it).
   */
  private readonly heldRegistrations = new Map<string, number>();
  private readonly pendingStarts = new Set<string>();
  private readonly maintenance = new Set<string>();
  private readonly scans = new Set<string>();
  private closing = false;
  private readonly admission: DatabaseAdmission;
  private readonly now: () => number;

  constructor(
    private readonly store: Pick<StateStore, "getProject" | "listProjects" | "authorizeReservation" | "getServerCapacitySettings"> & Partial<LegacyClaimFenceReader>,
    private readonly processes: Pick<ProcessManager, "snapshot"> & Partial<Pick<ProcessManager, "statusSummary">>,
    options: ProjectLifecycleOptions = {},
  ) {
    this.admission = admissionOf(store);
    this.now = options.now ?? Date.now;
  }

  resolveWorktree(project: Project, worktrees: Worktree[], requested?: string): Worktree {
    const path = requested ?? project.selectedWorktreePath ?? worktrees[0]?.path;
    const selected = worktrees.find((worktree) => worktree.path === path);
    if (!selected) throw new Error("Worktree nie należy do zarejestrowanego repozytorium lub już nie istnieje.");
    if (selected.prunable) throw new Error("Nie można uruchomić uszkodzonego worktree oznaczonego jako prunable.");
    return selected;
  }

  /**
   * The legacy fence of the claims cutover (D3-4/D3-5 variant A): whether the
   * registration has a live claim of the claim slot store at the runtime
   * clock. No legacy actor (owner string, lease token, provider binding or
   * human lease) is an exact-session bridge to a coordination session, so a
   * live claim refuses every legacy write that checks a reservation, its
   * holder's own legacy calls included. A store without the slot port (a
   * synthetic fixture) has no claims. A read that fails refuses.
   */
  assertNoSessionClaim(projectId: string): void {
    if (this.sessionClaimWorktree(projectId) !== null) throw new ReservationError("claim_conflict", "Projekt jest zarezerwowany przez sesję koordynacji.");
  }

  /**
   * The worktree a live session claim of the registration pins at the
   * runtime clock, or null when the slot is empty (or the store has no slot
   * port). A failed read, or a live claim without a readable path, throws
   * `claim_stale`: callers protecting a worktree fail closed.
   */
  sessionClaimWorktree(projectId: string): string | null {
    const slots = this.store.claimSlots;
    if (typeof slots !== "function") return null;
    let claim: unknown;
    try {
      claim = slots.call(this.store).readSlot(projectId, this.now())?.claim ?? null;
    } catch {
      throw new ReservationError("claim_stale", "The claim state of the project could not be read.");
    }
    if (claim === null) return null;
    const path = (claim as { worktreePath?: unknown }).worktreePath;
    if (typeof path !== "string" || path.length === 0) throw new ReservationError("claim_stale", "The claim state of the project could not be read.");
    return path;
  }

  assertReservationAllows(projectId: string, worktreePath: string | null, actor: OperationActor): void {
    this.assertNoSessionClaim(projectId);
    if (actor.humanTestReservation) {
      if (actor.binding || actor.leaseToken || actor.owner.startsWith("agent:")) throw new ReservationError("claim_stale", "Invalid human test authority.");
      actor.humanTestReservation(projectId, worktreePath);
      return;
    }
    const reservation = this.store.authorizeReservation(
      projectId,
      actor.owner,
      actor.leaseToken ? leaseTokenHash(actor.leaseToken) : undefined,
      actor.binding ?? null,
    );
    if (reservation && reservation.worktreePath !== worktreePath) {
      throw new Error(`Projekt jest zablokowany na ${basename(reservation.worktreePath)} przez ${reservation.owner}.`);
    }
  }

  requireAgentClaim(projectId: string, reservationId: string, actor: OperationActor): import("@/shared/contracts").Reservation {
    if (!actor.owner.startsWith("agent:mcp:") || !actor.leaseToken) {
      throw new ReservationError("claim_stale", "An active MCP agent claim is required.");
    }
    let reservation;
    try {
      reservation = this.store.authorizeReservation(projectId, actor.owner, leaseTokenHash(actor.leaseToken), actor.binding ?? null);
    } catch (error) {
      if (!(error instanceof ReservationError)) throw error;
      throw new ReservationError("claim_stale", "The MCP claim is stale, expired, or no longer active.");
    }
    if (!reservation || reservation.kind !== "agent" || reservation.id !== reservationId || reservation.projectId !== projectId) {
      throw new ReservationError("claim_stale", "The MCP claim is stale, expired, or no longer active.");
    }
    return reservation;
  }

  requireProject(id: string): Project {
    const project = this.store.getProject(id);
    if (!project) throw new Error("Nie znaleziono projektu.");
    return project;
  }

  acquireCapacity(project: Project): void {
    const status = this.capacityStatus();
    if (status.holders.some(({ projectId }) => projectId === project.id)) {
      this.pendingStarts.add(project.id);
      return;
    }
    if (status.enabled && status.used >= status.limit) {
      const holders = status.holders.map(({ projectName }) => projectName).join(", ");
      throw new Error(`Osiągnięto limit ${status.limit} uruchomionych serwerów. Aktywne: ${holders || "brak"}.`);
    }
    this.pendingStarts.add(project.id);
  }

  capacityStatus(snapshots?: ProjectSnapshot[]): ServerCapacityStatus {
    const settings = this.store.getServerCapacitySettings();
    const projects: Array<{ project: Pick<Project, "id" | "name">; runtime: ProjectSnapshot["runtime"] }> = snapshots
      ?? this.store.listProjects().map((project) => ({
        project,
        runtime: this.processes.snapshot(project.id),
      }));
    const holders = projects.flatMap(({ project, runtime }) => {
      const pending = this.pendingStarts.has(project.id);
      if (!pending && !runtime.pid && runtime.phase !== "starting" && runtime.phase !== "running" && runtime.phase !== "stopping") return [];
      const phase: ServerCapacityStatus["holders"][number]["phase"] = runtime.phase === "starting" || runtime.phase === "running" || runtime.phase === "stopping"
        ? runtime.phase
        : runtime.pid ? "stopping" : "starting";
      return [{
        projectId: project.id,
        projectName: project.name,
        phase,
      }];
    });
    return {
      ...settings,
      used: holders.length,
      available: settings.enabled ? Math.max(0, settings.limit - holders.length) : null,
      holders,
    };
  }

  capacityStatusCompact(): ServerCapacityStatus {
    const settings = this.store.getServerCapacitySettings();
    const holders = this.store.listProjects().flatMap((project) => {
      const runtime = this.processes.statusSummary?.(project.id) ?? this.processes.snapshot(project.id);
      const pending = this.pendingStarts.has(project.id);
      const ownsProcess = "ownsProcess" in runtime ? runtime.ownsProcess : "pid" in runtime && Boolean(runtime.pid);
      if (!pending && !ownsProcess && runtime.phase !== "starting" && runtime.phase !== "running" && runtime.phase !== "stopping") return [];
      const phase: ServerCapacityStatus["holders"][number]["phase"] =
        runtime.phase === "starting" || runtime.phase === "running" || runtime.phase === "stopping"
          ? runtime.phase : ownsProcess ? "stopping" : "starting";
      return [{ projectId: project.id, projectName: project.name, phase }];
    });
    return { ...settings, used: holders.length,
      available: settings.enabled ? Math.max(0, settings.limit - holders.length) : null, holders };
  }

  /**
   * Project serialization with database admission. A caller never holds
   * admission while it waits for the project: its admission is released for
   * the wait (`idle`) and the operation then runs admitted under the lock.
   * Holders therefore never wait on someone queued for admission. Long,
   * SQL-free phases inside the operation release admission again with `idle`.
   */
  async serialized<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Kontroler jest zamykany i nie przyjmuje nowych operacji.");
    const previous = this.locks.get(projectId);
    const current = (previous ?? Promise.resolve()).catch(() => undefined).then(() => this.admission.run(operation));
    this.locks.set(projectId, current);
    try {
      return await this.admission.idle(() => current);
    } finally {
      if (this.locks.get(projectId) === current) this.locks.delete(projectId);
    }
  }

  /**
   * The registration's lifecycle hold for an operation of the operations
   * runtime (D3-5: every `runtime.*` mutation and the claim slot changes).
   * It queues in the same per-registration chain as `serialized`, so runtime
   * changes, claim changes, legacy serialized work and registration holds of
   * one registration are mutually exclusive; there is no second lock map.
   *
   * Waits outside database admission (call it from a definition's SQL-free
   * `acquire`) until every earlier entry of the chain settled. Refuses with
   * {@link LifecycleHoldRefused} when the controller is closing (on entry
   * or once granted) or when `signal` aborts first; a refused hold never
   * blocks its successors. `release` is idempotent and synchronous;
   * shutdown drain waits for it.
   *
   * From its grant to its release new maintenance and scan permits of the
   * registration are refused, as under a registration hold. Permits taken
   * before the grant stay valid: the hold neither waits for nor refuses
   * because of them. A storage scan only reads, so refusing a runtime change
   * for it would deny normal runtime work for a background measurement; cache
   * deletion, the destructive maintenance of a registration's worktree, runs
   * as serialized work of the same chain and is over before the grant; and a
   * remote verification attempt's permits cover its own controller-owned
   * workspace and source cache, never a worktree the runtime launches from.
   */
  async holdRegistration(id: string, signal?: AbortSignal): Promise<RegistrationLease> {
    if (typeof id !== "string" || id.length === 0) throw new TypeError("A lifecycle hold needs a registration ID.");
    if (this.closing) throw new LifecycleHoldRefused("closing");
    if (signal?.aborted) throw new LifecycleHoldRefused("cancelled");
    const previous = this.locks.get(id);
    const ready = (previous ?? Promise.resolve()).then(() => undefined, () => undefined);
    let resolveHold!: () => void;
    const held = new Promise<void>((resolve) => { resolveHold = resolve; });
    const current = ready.then(() => held);
    this.locks.set(id, current);
    let released = false, granted = false;
    let unmark: (() => void) | null = null;
    const release = () => {
      if (released) return;
      released = true;
      unmark?.();
      resolveHold();
      // Queued successors own the entry once they replaced it. A granted hold that is still the head leaves at once, as
      // a registration hold does; one refused while queued leaves once its predecessors settled.
      if (granted) { if (this.locks.get(id) === current) this.locks.delete(id); return; }
      void current.then(() => { if (this.locks.get(id) === current) this.locks.delete(id); });
    };
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      if (!signal) return;
      onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([ready.then(() => "ready" as const), aborted]);
      if (outcome === "aborted" || signal?.aborted) { release(); throw new LifecycleHoldRefused("cancelled"); }
      granted = true;
      unmark = this.markHeld(id);
      if (this.closing) { release(); throw new LifecycleHoldRefused("closing"); }
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    return Object.freeze({ release });
  }

  /**
   * Takes the project lock for a registration move or detach without waiting
   * and without database admission. Returns null when the controller is
   * closing, the lock is taken, a start is pending, a maintenance or scan
   * permit exists, or the runtime is not settled: an active phase, a process
   * still owned after a failure, or an unreadable status. Serialized work for
   * the id queues behind the hold and shutdown drain waits for its release;
   * maintenance and scans are refused meanwhile. The holder must not call
   * `serialized` for the same id before releasing, and must release on every
   * exit. Database checks (claims, tests, mappings) remain the caller's.
   */
  tryAcquireRegistration(id: string): RegistrationLease | null {
    if (this.closing || typeof id !== "string" || id.length === 0) return null;
    if (this.locks.has(id) || this.pendingStarts.has(id)) return null;
    if (this.hasWorktreePermit(id) || !this.runtimeSettled(id)) return null;
    let resolveHold!: () => void;
    const hold = new Promise<void>((resolve) => { resolveHold = resolve; });
    const unmark = this.markHeld(id);
    let released = false;
    this.locks.set(id, hold);
    return Object.freeze({
      release: () => {
        if (released) return;
        released = true;
        unmark();
        // Queued successors own the entry now and remove it themselves.
        if (this.locks.get(id) === hold) this.locks.delete(id);
        resolveHold();
      },
    });
  }

  acquireMaintenance(projectId: string, worktreePath: string): (() => void) | null {
    if (this.closing || this.registrationHeld(projectId)) return null;
    const key = this.worktreeKey(projectId, worktreePath);
    if (this.maintenance.has(key) || this.scans.has(key)) return null;
    this.maintenance.add(key);
    return this.releaseFrom(this.maintenance, key);
  }

  acquireScan(projectId: string, worktreePath: string): (() => void) | null {
    if (this.closing || this.registrationHeld(projectId)) return null;
    const key = this.worktreeKey(projectId, worktreePath);
    if (this.maintenance.has(key) || this.scans.has(key)) return null;
    this.scans.add(key);
    return this.releaseFrom(this.scans, key);
  }

  closeAdmission(): void { this.closing = true; }

  async closeAndDrain(): Promise<void> {
    this.closeAdmission();
    await Promise.allSettled([...this.locks.values()]);
  }

  isProjectActive(projectId: string): boolean {
    const phase = this.processes.snapshot(projectId).phase;
    return phase === "running" || phase === "starting" || phase === "stopping";
  }

  releaseCapacity(projectId: string): void {
    this.pendingStarts.delete(projectId);
  }

  private releaseFrom(owners: Set<string>, key: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      owners.delete(key);
    };
  }

  private registrationHeld(projectId: string): boolean {
    return this.heldRegistrations.has(projectId);
  }

  /** Counts a granted hold of `id`; the returned function uncounts it, at most once. */
  private markHeld(id: string): () => void {
    this.heldRegistrations.set(id, (this.heldRegistrations.get(id) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const count = (this.heldRegistrations.get(id) ?? 1) - 1;
      if (count > 0) this.heldRegistrations.set(id, count); else this.heldRegistrations.delete(id);
    };
  }

  private hasWorktreePermit(projectId: string): boolean {
    const prefix = `${projectId}\0`;
    for (const key of this.maintenance) if (key.startsWith(prefix)) return true;
    for (const key of this.scans) if (key.startsWith(prefix)) return true;
    return false;
  }

  /** Only a stopped or failed runtime without an owned process is settled; any doubt refuses. */
  private runtimeSettled(projectId: string): boolean {
    try {
      if (this.processes.statusSummary) {
        const summary = this.processes.statusSummary(projectId);
        return (summary.phase === "stopped" || summary.phase === "failed") && summary.ownsProcess === false;
      }
      const snapshot = this.processes.snapshot(projectId);
      return (snapshot.phase === "stopped" || snapshot.phase === "failed") && snapshot.pid === null;
    } catch {
      return false;
    }
  }

  private worktreeKey(projectId: string, worktreePath: string): string {
    return `${projectId}\0${worktreePath}`;
  }
}

export type LifecycleAccess = Pick<ProjectLifecycle, "serialized" | "requireProject" | "resolveWorktree" | "assertReservationAllows" | "requireAgentClaim"> & Partial<Pick<ProjectLifecycle, "assertNoSessionClaim">>;
/** The lifecycle coordination of the operations runtime's runtime and claim effects. */
export type RegistrationHold = Pick<ProjectLifecycle, "holdRegistration">;
export type RuntimeCapacity = Pick<ProjectLifecycle, "acquireCapacity" | "releaseCapacity" | "capacityStatus" | "isProjectActive">;
export type WorktreeMaintenanceAccess = Pick<ProjectLifecycle, "acquireMaintenance" | "acquireScan">;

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
  /** Only a shared human operation creates this verifier from the opaque actor and durable lease. */
  humanClaim?: (projectId: string, reservationId: string) => import("@/shared/contracts").Reservation;
  humanTestReservation?: (projectId: string, worktreePath: string | null) => void;
  leaseToken?: string;
  /** Scoped agent leases also bind the authenticated principal and credential. */
  binding?: ReservationBinding;
}

/** Exclusive hold on one registration for an unmounted move or detach. */
export interface RegistrationLease {
  /** Idempotent. Lets queued serialized work, maintenance and scans proceed. */
  release(): void;
}

export function leaseTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The facade creates one authority and shares it across application modules. */
export class ProjectLifecycle {
  private readonly locks = new Map<string, Promise<unknown>>();
  /**
   * Marks lock entries that descend from a registration hold. A hold sits at
   * the root of its project's chain; serialized work queued behind it shares
   * its state, so maintenance and scans see the hold until it is released.
   */
  private readonly registrationHolds = new WeakMap<Promise<unknown>, { released: boolean }>();
  private readonly pendingStarts = new Set<string>();
  private readonly maintenance = new Set<string>();
  private readonly scans = new Set<string>();
  private closing = false;
  private readonly admission: DatabaseAdmission;

  constructor(
    private readonly store: Pick<StateStore, "getProject" | "listProjects" | "authorizeReservation" | "getServerCapacitySettings">,
    private readonly processes: Pick<ProcessManager, "snapshot"> & Partial<Pick<ProcessManager, "statusSummary">>,
  ) {
    this.admission = admissionOf(store);
  }

  resolveWorktree(project: Project, worktrees: Worktree[], requested?: string): Worktree {
    const path = requested ?? project.selectedWorktreePath ?? worktrees[0]?.path;
    const selected = worktrees.find((worktree) => worktree.path === path);
    if (!selected) throw new Error("Worktree nie należy do zarejestrowanego repozytorium lub już nie istnieje.");
    if (selected.prunable) throw new Error("Nie można uruchomić uszkodzonego worktree oznaczonego jako prunable.");
    return selected;
  }

  assertReservationAllows(projectId: string, worktreePath: string | null, actor: OperationActor): void {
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

  requireBoundClaim(projectId: string, reservationId: string, actor: OperationActor): import("@/shared/contracts").Reservation {
    if (!actor.humanClaim) return this.requireAgentClaim(projectId, reservationId, actor);
    if (actor.binding || actor.leaseToken || actor.owner.startsWith("agent:")) throw new ReservationError("claim_stale", "Invalid human claim authority.");
    const claim = actor.humanClaim(projectId, reservationId);
    if (claim.kind !== "human" || claim.id !== reservationId || claim.projectId !== projectId) throw new ReservationError("claim_stale", "Stale human claim.");
    return claim;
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
    const hold = previous && this.registrationHolds.get(previous);
    if (hold) this.registrationHolds.set(current, hold);
    this.locks.set(projectId, current);
    try {
      return await this.admission.idle(() => current);
    } finally {
      if (this.locks.get(projectId) === current) this.locks.delete(projectId);
    }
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
    const state = { released: false };
    this.registrationHolds.set(hold, state);
    this.locks.set(id, hold);
    return Object.freeze({
      release: () => {
        if (state.released) return;
        state.released = true;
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
    const head = this.locks.get(projectId);
    const hold = head && this.registrationHolds.get(head);
    return hold ? !hold.released : false;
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

export type LifecycleAccess = Pick<ProjectLifecycle, "serialized" | "requireProject" | "resolveWorktree" | "assertReservationAllows" | "requireAgentClaim"> & Partial<Pick<ProjectLifecycle, "requireBoundClaim">>;
export type RuntimeCapacity = Pick<ProjectLifecycle, "acquireCapacity" | "releaseCapacity" | "capacityStatus" | "isProjectActive">;
export type WorktreeMaintenanceAccess = Pick<ProjectLifecycle, "acquireMaintenance" | "acquireScan">;
